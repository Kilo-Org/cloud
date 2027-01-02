import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  AgentPermissionsEditor as AgentPermissionsEditorComponent,
  PermissionDraft,
} from './AgentPermissionsEditor';
import { parseAgentPermissionsV2, type AgentPermissionsV2Document } from './permission-policy-json';
import type { PermissionPatternRulesTable as PermissionPatternRulesTableComponent } from './PermissionPatternRulesTable';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@/components/ui/select', () => {
  const SelectContext = React.createContext<{
    value: string;
    disabled?: boolean;
    onValueChange: (value: string) => void;
  } | null>(null);

  function Select({
    value,
    disabled,
    onValueChange,
    children,
  }: {
    value: string;
    disabled?: boolean;
    onValueChange: (value: string) => void;
    children?: React.ReactNode;
  }) {
    return createElement(
      SelectContext.Provider,
      { value: { value, disabled, onValueChange } },
      children
    );
  }

  const SelectTrigger = React.forwardRef<
    HTMLSelectElement,
    { id?: string; 'aria-label'?: string; className?: string }
  >(function SelectTrigger({ id, className, 'aria-label': ariaLabel }, ref) {
    const select = React.useContext(SelectContext);
    if (!select) return null;
    const source = ariaLabel?.startsWith('Source constraint');
    const options = source
      ? [
          ['any', 'Any source'],
          ['plugin', 'Plugin'],
          ['project', 'Tool file'],
        ]
      : [
          ['all', 'All operating systems'],
          ['linux', 'Linux'],
          ['macos', 'macOS'],
          ['windows', 'Windows'],
        ];
    return createElement(
      'select',
      {
        ref,
        id,
        className,
        'aria-label': ariaLabel,
        value: select.value,
        disabled: select.disabled,
        onChange: (event: React.ChangeEvent<HTMLSelectElement>) =>
          select.onValueChange(event.target.value),
      },
      options.map(([value, label]) => createElement('option', { key: value, value }, label))
    );
  });

  const Empty = () => null;
  return {
    Select,
    SelectContent: Empty,
    SelectItem: Empty,
    SelectTrigger,
    SelectValue: Empty,
  };
});

jest.mock('@/components/ui/tabs', () => {
  const TabsContext = React.createContext<{
    value: string;
    onValueChange: (value: string) => void;
  } | null>(null);

  function Tabs({
    value,
    onValueChange,
    className,
    children,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    className?: string;
    children?: React.ReactNode;
  }) {
    return createElement(
      TabsContext.Provider,
      { value: { value, onValueChange } },
      createElement('div', { className }, children)
    );
  }

  function TabsList({ className, children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
    return createElement('div', { ...props, role: 'tablist', className }, children);
  }

  function TabsTrigger({
    value,
    className,
    children,
    disabled,
  }: {
    value: string;
    className?: string;
    children?: React.ReactNode;
    disabled?: boolean;
  }) {
    const tabs = React.useContext(TabsContext);
    const active = tabs?.value === value;
    return createElement(
      'button',
      {
        type: 'button',
        role: 'tab',
        className,
        disabled,
        'aria-selected': active,
        'data-state': active ? 'active' : 'inactive',
        onClick: () => tabs?.onValueChange(value),
      },
      children
    );
  }

  function TabsContent({
    value,
    forceMount,
    className,
    children,
  }: {
    value: string;
    forceMount?: boolean;
    className?: string;
    children?: React.ReactNode;
  }) {
    const tabs = React.useContext(TabsContext);
    const active = tabs?.value === value;
    if (!active && !forceMount) return null;
    return createElement(
      'div',
      {
        role: 'tabpanel',
        className,
        hidden: !active,
        'data-state': active ? 'active' : 'inactive',
        'data-tab-value': value,
      },
      children
    );
  }

  return { Tabs, TabsContent, TabsList, TabsTrigger };
});

jest.mock('@/components/ui/dialog', () => {
  const PassThrough = ({ children }: { children?: React.ReactNode }) => children;
  return {
    Dialog: PassThrough,
    DialogTrigger: PassThrough,
    DialogContent: ({
      children,
      className,
      overlayClassName,
    }: {
      children?: React.ReactNode;
      className?: string;
      overlayClassName?: string;
    }) =>
      createElement(
        React.Fragment,
        null,
        createElement('div', { 'data-dialog-overlay': '', className: overlayClassName }),
        createElement('div', { role: 'dialog', className }, children)
      ),
    DialogDescription: ({ children }: { children?: React.ReactNode }) =>
      createElement('p', null, children),
    DialogFooter: PassThrough,
    DialogHeader: PassThrough,
    DialogTitle: ({ children }: { children?: React.ReactNode }) =>
      createElement('h2', null, children),
    DialogClose: PassThrough,
  };
});

jest.mock('@/components/ui/popover', () => {
  const PassThrough = ({ children }: { children?: React.ReactNode }) => children;
  return {
    Popover: PassThrough,
    PopoverTrigger: PassThrough,
    PopoverContent: ({ children, className }: { children?: React.ReactNode; className?: string }) =>
      createElement('div', { className }, children),
  };
});

jest.mock('@/components/ui/dropdown-menu', () => {
  const PassThrough = ({ children }: { children?: React.ReactNode }) => children;
  return {
    DropdownMenu: PassThrough,
    DropdownMenuTrigger: PassThrough,
    DropdownMenuContent: PassThrough,
    DropdownMenuRadioGroup: PassThrough,
    DropdownMenuRadioItem: PassThrough,
  };
});

jest.mock('@/components/ui/tooltip', () => {
  const PassThrough = ({ children }: { children?: React.ReactNode }) => children;
  return {
    Tooltip: PassThrough,
    TooltipRoot: PassThrough,
    TooltipProvider: PassThrough,
    TooltipTrigger: PassThrough,
    TooltipContent: PassThrough,
  };
});

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

type PatternTableCall = ComponentProps<typeof PermissionPatternRulesTableComponent>;

const mockPatternTableCalls: PatternTableCall[] = [];

jest.mock('./PermissionPatternRulesTable', () => {
  const actual = jest.requireActual<
    {
      PermissionPatternRulesTable: typeof PermissionPatternRulesTableComponent;
    } & Record<string, unknown>
  >('./PermissionPatternRulesTable');
  function PermissionPatternRulesTable(props: PatternTableCall) {
    mockPatternTableCalls.push(props);
    return createElement(actual.PermissionPatternRulesTable, props);
  }
  return { ...actual, PermissionPatternRulesTable };
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireHere = createRequire(__filename);
const linkedom = (() => {
  try {
    return requireHere('linkedom') as LinkedomModule;
  } catch {
    return requireHere(
      '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as LinkedomModule;
  }
})();

function nearLimitDocument(): AgentPermissionsV2Document {
  return {
    mcp_tools: {
      fallback: 'ask',
      rules: Array.from({ length: 100 }, (_, index) => ({
        pattern: `${String(index).padStart(3, '0')}${'a'.repeat(70)}`,
        action: 'ask',
        server: {
          url: `https://mcp.example.com/${String(index).padStart(3, '0')}${'p'.repeat(70)}/*`,
        },
      })),
    },
    custom_tools: {
      fallback: 'deny',
      rules: Array.from({ length: 100 }, (_, index) => ({
        pattern: `${String(index).padStart(3, '0')}${'b'.repeat(70)}`,
        action: 'ask',
      })),
    },
  };
}

function installDom() {
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const clipboardWrite = jest.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  const navigator = Object.create(window.navigator) as Navigator;
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: clipboardWrite } });
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  for (const [name, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  document.oninput = null;
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    clipboardWrite,
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

type Mounted = { root?: Root; cleanup: () => void };

let AgentPermissionsEditor!: typeof AgentPermissionsEditorComponent;
const loadAgentPermissionsEditor = () => import('./AgentPermissionsEditor');
type AgentPermissionsEditorModule = Awaited<ReturnType<typeof loadAgentPermissionsEditor>>;
let formatAgentPermissionsV2Draft!: AgentPermissionsEditorModule['formatAgentPermissionsV2Draft'];
let mounted: Mounted | undefined;

beforeAll(async () => {
  ({ AgentPermissionsEditor, formatAgentPermissionsV2Draft } = await loadAgentPermissionsEditor());
});

async function mountEditor(initialDraft: PermissionDraft, busy = false) {
  const dom = installDom();
  const changes: PermissionDraft[] = [];
  const entry: Mounted = {
    cleanup: () => {
      if (entry.root) act(() => entry.root?.unmount());
      dom.cleanup();
    },
  };
  mounted = entry;

  function Harness() {
    const [draft, setDraft] = useState(initialDraft);
    return createElement(AgentPermissionsEditor, {
      draft,
      busy,
      onChange: next => {
        changes.push(next);
        setDraft(next);
      },
    });
  }

  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(createElement(Harness));
  });
  return { ...dom, changes };
}

function button(container: HTMLElement, label: string) {
  const result = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === label
  );
  if (!result) throw new Error(`Button missing: ${label}`);
  return result;
}

function click(element: HTMLElement) {
  void act(() => element.dispatchEvent(new Event('click', { bubbles: true })));
}

function reactProps<Props>(element: Element): Props {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('React element props missing');
  return (element as unknown as Record<string, unknown>)[key] as Props;
}

async function upload(input: HTMLInputElement, file: Pick<File, 'text'> & { size?: number }) {
  const props = reactProps<{
    onChange: (event: {
      currentTarget: { files: Pick<File, 'text' | 'size'>[]; value: string };
    }) => void;
  }>(input);
  await act(async () => {
    props.onChange({ currentTarget: { files: [{ size: 0, ...file }], value: '' } });
    await Promise.resolve();
    await Promise.resolve();
  });
}

function editJson(container: HTMLElement, value: string) {
  const textarea = container.querySelector('textarea[id$="-json"]');
  if (!textarea) throw new Error('JSON textarea missing');
  const props = reactProps<{ onChange: (event: { target: { value: string } }) => void }>(textarea);
  act(() => props.onChange({ target: { value } }));
}

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
  mockPatternTableCalls.length = 0;
  jest.clearAllMocks();
});

describe('formatAgentPermissionsV2Draft', () => {
  it('keeps near-limit documents parseable while still formatting ordinary documents', () => {
    const document = nearLimitDocument();
    const compact = JSON.stringify(document);
    const formatted = JSON.stringify(document, null, 2);
    expect(Buffer.byteLength(compact)).toBeLessThanOrEqual(32 * 1024);
    expect(Buffer.byteLength(formatted)).toBeGreaterThan(Buffer.byteLength(compact));

    const text = formatAgentPermissionsV2Draft(document);
    expect(text).toBe(formatted);
    expect(parseAgentPermissionsV2(text)).toEqual({ ok: true, value: document });

    const small: AgentPermissionsV2Document = { mcp_tools: { fallback: 'ask', rules: [] } };
    expect(formatAgentPermissionsV2Draft(small)).toBe(JSON.stringify(small, null, 2));
  });
});

describe('AgentPermissionsEditor', () => {
  const document = {
    tools: { websearch: 'allow' },
    shell: { allowed_shells: ['bash'], fallback: 'ask', rules: [] },
    mcp_tools: { fallback: 'ask', rules: [{ pattern: 'github_*', action: 'allow' }] },
    custom_tools: { fallback: 'deny', rules: [{ pattern: 'deploy_*', action: 'ask' }] },
  } satisfies AgentPermissionsV2Document;

  it('renders three stable, left-aligned tabs and splits built-in from MCP/custom rules', async () => {
    const { container } = await mountEditor({ schemaVersion: 2, view: 'rules', document });
    const tabs = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]'));

    expect(tabs.map(tab => tab.textContent?.trim())).toEqual([
      'Built-in & Shell',
      'MCP & Custom',
      'JSON',
    ]);
    expect(tabs.every(tab => tab.className.includes('border-transparent'))).toBe(true);
    expect(tabs.every(tab => tab.className.includes('transition-none'))).toBe(true);
    expect(tabs[0]?.parentElement?.className).toContain('-ml-1');
    expect(tabs[0]?.parentElement?.parentElement?.className).toContain('justify-start');

    const builtin = container.querySelector<HTMLElement>('[data-tab-value="builtin"]');
    const mcp = container.querySelector<HTMLElement>('[data-tab-value="mcp"]');
    expect(builtin?.getAttribute('data-state')).toBe('active');
    expect(builtin?.textContent).toContain('Shell commands');
    expect(builtin?.textContent).not.toContain('MCP tools');
    expect(mcp?.textContent).toContain('MCP tools');
    expect(mcp?.textContent).toContain('Custom tools');
    expect(mcp?.textContent).not.toContain('Shell commands');

    click(button(container, 'MCP & Custom'));
    expect(mcp?.getAttribute('data-state')).toBe('active');
    expect(builtin?.getAttribute('data-state')).toBe('inactive');
  });

  it('keeps restrict-only and All OS guidance visible across the visual policy tabs', async () => {
    const { container } = await mountEditor({ schemaVersion: 2, view: 'rules', document });
    const guidance = () =>
      container.querySelector('[aria-label="How organization permissions combine"]');

    expect(guidance()?.textContent).toContain(
      'Allow only means the organization does not restrict the action. It does not force execution: local, MDM, sandbox, hard-agent or another managed layer may still ask or deny.'
    );
    expect(guidance()?.textContent).toContain(
      'All OS is the baseline. Matching Linux, macOS or Windows rules are added to it. An OS-specific Allow cannot relax an All OS Ask or Deny.'
    );

    click(button(container, 'MCP & Custom'));
    expect(guidance()?.textContent).toContain('All OS is the baseline.');

    click(button(container, 'JSON'));
    expect(guidance()).toBeNull();

    click(button(container, 'Built-in & Shell'));
    expect(guidance()?.textContent).toContain('It does not force execution');
  });

  it('restores an unfinished visual draft from unchanged JSON but validates edits', async () => {
    const unfinished = {
      mcp_tools: {
        fallback: 'deny',
        rules: [{ pattern: 'github_*', action: 'ask', server: { url: 'https://mcp.test/?x=1' } }],
      },
    } satisfies AgentPermissionsV2Document;
    const { container, changes } = await mountEditor({
      schemaVersion: 2,
      view: 'rules',
      document: unfinished,
    });
    click(button(container, 'JSON'));
    click(button(container, 'MCP & Custom'));
    expect(changes.at(-1)).toMatchObject({ view: 'rules', document: unfinished });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    click(button(container, 'JSON'));
    editJson(container, '{ invalid');
    click(button(container, 'Built-in & Shell'));
    expect(changes.at(-1)).toMatchObject({ view: 'json', text: '{ invalid' });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Invalid JSON');
  });

  it.each(['edit', 'switch tabs'])('ignores a pending file read after a newer %s', async action => {
    const { container, changes } = await mountEditor({
      schemaVersion: 2,
      view: 'json',
      text: JSON.stringify(document),
      document,
    });
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Upload policy JSON"]'
    );
    if (!input) throw new Error('JSON upload input missing');
    const read = Promise.withResolvers<string>();
    await upload(input, { text: () => read.promise });
    if (action === 'edit') editJson(container, '{"tools":{}}');
    else click(button(container, 'MCP & Custom'));
    const latest = changes.at(-1);
    expect(latest?.view).toBe(action === 'edit' ? 'json' : 'rules');
    await act(async () => {
      read.resolve('{}');
    });
    expect(changes.at(-1)).toBe(latest);
  });

  it('rejects oversized JSON before reading and accepts the exact authored limit', async () => {
    const { container, changes } = await mountEditor({
      schemaVersion: 2,
      view: 'json',
      text: JSON.stringify(document),
      document,
    });
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Upload policy JSON"]'
    );
    if (!input) throw new Error('JSON upload input missing');
    const text = jest.fn<() => Promise<string>>().mockResolvedValue('{}'.padEnd(64 * 1024));
    await upload(input, { size: 64 * 1024 + 1, text });
    expect(text).not.toHaveBeenCalled();
    expect(changes).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('64 KiB');
    await upload(input, { size: 64 * 1024, text });
    expect(text).toHaveBeenCalledTimes(1);
    expect(changes.at(-1)).toMatchObject({ document: {}, text: '{}'.padEnd(64 * 1024) });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('copies JSON and applies valid uploads while retaining the last valid document for invalid files', async () => {
    const initialText = JSON.stringify(document, null, 2);
    const { container, changes, clipboardWrite } = await mountEditor({
      schemaVersion: 2,
      view: 'json',
      text: initialText,
      document,
    });

    const copy = container.querySelector<HTMLButtonElement>('[aria-label="Copy policy JSON"]');
    if (!copy) throw new Error('JSON copy button missing');
    const copyProps = reactProps<{ onClick: () => void }>(copy);
    await act(async () => {
      copyProps.onClick();
      await Promise.resolve();
    });
    expect(clipboardWrite).toHaveBeenCalledWith(initialText);
    expect(container.querySelector('[aria-label="Policy JSON copied"]')).not.toBeNull();

    const input = container.querySelector<HTMLInputElement>(
      'input[type="file"][aria-label="Upload policy JSON"]'
    );
    if (!input) throw new Error('JSON upload input missing');
    const uploadedDocument = {
      mcp_tools: { fallback: 'allow', rules: [{ pattern: 'uploaded_*', action: 'deny' }] },
    } satisfies AgentPermissionsV2Document;
    const validText = JSON.stringify(uploadedDocument);
    await upload(input, { text: jest.fn<() => Promise<string>>().mockResolvedValue(validText) });
    expect(changes.at(-1)).toMatchObject({ text: validText, document: uploadedDocument });
    expect(container.querySelector('[role="alert"]')).toBeNull();

    const currentInput = container.querySelector<HTMLInputElement>(
      'input[type="file"][aria-label="Upload policy JSON"]'
    );
    if (!currentInput) throw new Error('JSON upload input missing after valid upload');
    await upload(currentInput, {
      text: jest.fn<() => Promise<string>>().mockResolvedValue('{ invalid'),
    });
    expect(changes.at(-1)).toMatchObject({ text: '{ invalid', document: uploadedDocument });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Invalid JSON');
  });

  it('reports copy and upload read failures without changing the draft', async () => {
    const initialText = JSON.stringify(document);
    const { container, changes, clipboardWrite } = await mountEditor({
      schemaVersion: 2,
      view: 'json',
      text: initialText,
      document,
    });
    clipboardWrite.mockRejectedValueOnce(new Error('denied'));
    const copy = container.querySelector<HTMLButtonElement>('[aria-label="Copy policy JSON"]');
    if (!copy) throw new Error('JSON copy button missing');
    const copyProps = reactProps<{ onClick: () => void }>(copy);
    await act(async () => {
      copyProps.onClick();
      await Promise.resolve();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Unable to copy the JSON'
    );

    const input = container.querySelector<HTMLInputElement>(
      'input[type="file"][aria-label="Upload policy JSON"]'
    );
    if (!input) throw new Error('JSON upload input missing');
    await upload(input, { text: jest.fn<() => Promise<string>>().mockRejectedValue(new Error()) });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Unable to read this JSON file'
    );
    expect(changes).toHaveLength(0);
  });

  it('shows the new JSON help and sample policy above the drawer, then copies the sample', async () => {
    const { container, clipboardWrite } = await mountEditor({
      schemaVersion: 2,
      view: 'json',
      text: JSON.stringify(document),
      document,
    });

    expect(container.textContent).toContain(
      'Paste or upload raw policy JSON here. It will be validated before you save the policy or return to the visual editor.'
    );
    expect(container.textContent).toContain('View a sample policy');
    const dialog = Array.from(container.querySelectorAll<HTMLElement>('[role="dialog"]')).find(
      candidate => candidate.textContent?.includes('Sample Agent permissions policy')
    );
    expect(dialog?.className).toContain('z-[90]');
    expect(dialog?.previousElementSibling?.className).toContain('z-[90]');
    expect(dialog?.textContent).toContain('Sample Agent permissions policy');
    expect(dialog?.textContent).toContain(
      'built-in tools, shell commands, MCP tools, custom tools, and OS-specific policy layers'
    );
    expect(dialog?.textContent).toContain('"github_delete_*"');
    expect(dialog?.textContent).toContain('"windows_build_*"');

    const sampleCopy = Array.from(dialog?.querySelectorAll('button') ?? []).find(
      candidate => candidate.textContent?.trim() === 'Copy policy JSON'
    );
    if (!sampleCopy) throw new Error('Sample copy button missing');
    const sampleCopyProps = reactProps<{ onClick: () => void }>(sampleCopy);
    await act(async () => {
      sampleCopyProps.onClick();
      await Promise.resolve();
    });
    expect(clipboardWrite).toHaveBeenLastCalledWith(expect.stringContaining('"by_os"'));
    expect(dialog?.textContent).toContain('Copied');
  });

  function changeValue(element: Element, value: string) {
    const props = reactProps<{ onChange: (event: { target: { value: string } }) => void }>(element);
    act(() => props.onChange({ target: { value } }));
  }

  function patternCalls(name: string) {
    return mockPatternTableCalls.filter(call => call.name === name);
  }

  function latestPatternCall(name: string) {
    const calls = patternCalls(name);
    const latest = calls.at(-1);
    if (!latest) throw new Error(`Pattern table missing: ${name}`);
    return latest;
  }

  it('preserves pattern rule ordering and stable table props across search and OS filter changes', async () => {
    const patternDocument = {
      tools: {
        external_directory: { fallback: 'ask', rules: [{ pattern: '/tmp/**', action: 'allow' }] },
        read: {
          rules: [
            { pattern: 'src/**', action: 'allow' },
            { pattern: '*', action: 'deny' },
          ],
        },
        edit: { fallback: 'deny', rules: [{ pattern: 'src/**', action: 'ask' }] },
      },
      by_os: {
        linux: {
          tools: {
            external_directory: { rules: [{ pattern: '/var/**', action: 'ask' }] },
            read: { rules: [{ pattern: '/etc/**', action: 'deny' }] },
            edit: { rules: [{ pattern: 'linux/**', action: 'deny' }] },
          },
        },
        macos: {
          tools: {
            edit: { fallback: 'allow', rules: [{ pattern: '**/*.swift', action: 'ask' }] },
          },
        },
      },
    } satisfies AgentPermissionsV2Document;
    const { container } = await mountEditor({
      schemaVersion: 2,
      view: 'rules',
      document: patternDocument,
    });

    const initialRead = latestPatternCall('Read');
    expect(initialRead.rules.map(({ os, rule }) => [os, rule.pattern, rule.action])).toEqual([
      ['all', 'src/**', 'allow'],
      ['all', '*', 'deny'],
      ['linux', '/etc/**', 'deny'],
    ]);
    expect(initialRead.order).toEqual([]);
    expect(initialRead.rules[0]?.index).toBe(0);
    expect(initialRead.rules[1]?.index).toBe(1);
    expect(initialRead.rules[2]?.index).toBe(0);

    const initialEdit = latestPatternCall('Edit');
    const initialExternal = latestPatternCall('External Directory');
    expect(initialEdit.order).toBe(initialExternal.order);

    const search = container.querySelector<HTMLInputElement>(
      'input[placeholder="Search by tool, pattern, or action"]'
    );
    if (!search) throw new Error('Search input missing');
    changeValue(search, '**');

    const searchMatchesRules = new Map<string, NonNullable<PatternTableCall['matchesRule']>>();
    for (const [name, initial] of [
      ['Read', initialRead],
      ['Edit', initialEdit],
      ['External Directory', initialExternal],
    ] as const) {
      const updated = latestPatternCall(name);
      expect(updated.rules).toBe(initial.rules);
      expect(updated.order).toBe(initial.order);
      expect(updated.createRule).toBe(initial.createRule);
      expect(updated.onEdit).toBe(initial.onEdit);
      expect(updated.onOrderChange).toBe(initial.onOrderChange);
      expect(updated.onChange).toBe(initial.onChange);
      expect(updated.onMoveScope).toBe(initial.onMoveScope);
      if (typeof updated.matchesRule !== 'function') {
        throw new Error(`matchesRule missing: ${name}`);
      }
      expect(updated.matchesRule(updated.rules[0]!.rule)).toBe(true);
      expect(updated.matchesRule({ pattern: 'no-match', action: 'allow' })).toBe(false);
      searchMatchesRules.set(name, updated.matchesRule);
    }

    const osSelect = container.querySelector<HTMLSelectElement>('select[id$="-os"]');
    if (!osSelect) throw new Error('OS filter missing');
    changeValue(osSelect, 'linux');

    for (const [name, initial] of [
      ['Read', initialRead],
      ['Edit', initialEdit],
      ['External Directory', initialExternal],
    ] as const) {
      const updated = latestPatternCall(name);
      expect(updated.filter).toBe('linux');
      expect(updated.rules).toBe(initial.rules);
      expect(updated.order).toBe(initial.order);
      expect(updated.createRule).toBe(initial.createRule);
      expect(updated.onEdit).toBe(initial.onEdit);
      expect(updated.onOrderChange).toBe(initial.onOrderChange);
      expect(updated.onChange).toBe(initial.onChange);
      expect(updated.onMoveScope).toBe(initial.onMoveScope);
      expect(updated.matchesRule).toBe(searchMatchesRules.get(name));
    }

    changeValue(search, '');
    for (const name of ['Read', 'Edit', 'External Directory'] as const) {
      expect(latestPatternCall(name).filter).toBe('linux');
      expect(latestPatternCall(name).matchesRule).toBeUndefined();
    }

    changeValue(search, 'missing-rule-query');
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      'No rules match your search in Linux.'
    );
  });

  it('keeps untouched pattern tools stable while editing scalar defaults and another tool', async () => {
    const patternDocument = {
      tools: {
        external_directory: { fallback: 'ask', rules: [{ pattern: '/tmp/**', action: 'allow' }] },
        read: { fallback: 'ask', rules: [{ pattern: 'src/**', action: 'allow' }] },
        edit: { fallback: 'deny', rules: [{ pattern: 'src/**', action: 'ask' }] },
      },
    } satisfies AgentPermissionsV2Document;
    const { container, changes } = await mountEditor({
      schemaVersion: 2,
      view: 'rules',
      document: patternDocument,
    });

    const initialRead = latestPatternCall('Read');
    const initialEdit = latestPatternCall('Edit');
    const initialExternal = latestPatternCall('External Directory');
    const initialExternalRules = initialExternal.rules.map(({ rule, os, index }) => ({
      rule: { ...rule },
      os,
      index,
    }));
    const initialExternalOrder = initialExternal.order.map(rule => ({ ...rule }));
    const initialCounts = {
      read: patternCalls('Read').length,
      edit: patternCalls('Edit').length,
      external: patternCalls('External Directory').length,
    };

    const allowGlob = container.querySelector<HTMLElement>('[aria-label="Allow default for glob"]');
    if (!allowGlob) throw new Error('Glob default action missing');
    const changesBeforeGlob = changes.length;
    click(allowGlob);
    expect(changes).toHaveLength(changesBeforeGlob + 1);
    expect(changes.at(-1)).toMatchObject({
      schemaVersion: 2,
      view: 'rules',
      document: { tools: { glob: 'allow' } },
    });
    expect(
      container
        .querySelector<HTMLButtonElement>('[aria-label="Allow default for glob"]')
        ?.getAttribute('aria-pressed')
    ).toBe('true');
    expect(patternCalls('Read')).toHaveLength(initialCounts.read);
    expect(patternCalls('Edit')).toHaveLength(initialCounts.edit);
    expect(patternCalls('External Directory')).toHaveLength(initialCounts.external);

    const readInput = container.querySelector<HTMLInputElement>(
      '[aria-label="Pattern 1 for Read"]'
    );
    if (!readInput) throw new Error('Read pattern input missing');
    changeValue(readInput, 'packages/**');
    const updatedRead = latestPatternCall('Read');
    expect(updatedRead.rules).not.toBe(initialRead.rules);
    expect(updatedRead.rules[0]?.rule.pattern).toBe('packages/**');
    expect(patternCalls('Read')).toHaveLength(initialCounts.read + 1);
    expect(patternCalls('Edit')).toHaveLength(initialCounts.edit);
    expect(patternCalls('External Directory')).toHaveLength(initialCounts.external);

    const allowEdit = container.querySelector<HTMLElement>('[aria-label="Allow default for Edit"]');
    if (!allowEdit) throw new Error('Edit default action missing');
    const changesBeforeEdit = changes.length;
    click(allowEdit);
    expect(changes).toHaveLength(changesBeforeEdit + 1);
    expect(changes.at(-1)).toMatchObject({
      document: {
        tools: {
          edit: { fallback: 'allow', rules: [{ pattern: 'src/**', action: 'ask' }] },
        },
      },
    });
    const updatedEdit = latestPatternCall('Edit');
    expect(updatedEdit.rules).toBe(initialEdit.rules);
    expect(updatedEdit.order).toBe(initialEdit.order);
    expect(patternCalls('Read')).toHaveLength(initialCounts.read + 1);
    expect(patternCalls('Edit')).toHaveLength(initialCounts.edit + 1);
    expect(patternCalls('External Directory')).toHaveLength(initialCounts.external);
    expect(
      container.querySelector('[aria-label="Allow default for Edit"]')?.getAttribute('aria-pressed')
    ).toBe('true');

    const finalExternal = latestPatternCall('External Directory');
    expect(finalExternal.rules).toEqual(initialExternalRules);
    expect(finalExternal.order).toEqual(initialExternalOrder);
    expect(patternCalls('External Directory')).toHaveLength(initialCounts.external);
    expect(patternCalls('Read')).toHaveLength(initialCounts.read + 1);
    expect(patternCalls('Edit')).toHaveLength(initialCounts.edit + 1);
  });
});
