import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { McpCustomToolsEditor as McpCustomToolsEditorComponent } from './McpCustomToolsEditor';
import { parseAgentPermissionsV2, type AgentPermissionsV2Document } from './permission-policy-json';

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
    const options = ariaLabel?.startsWith('Source constraint')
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

jest.mock('@/components/ui/dropdown-menu', () => {
  function DropdownMenu({ children }: { children?: React.ReactNode }) {
    return createElement('div', { 'data-dropdown-menu': '' }, children);
  }
  const PassThrough = ({ children }: { children?: React.ReactNode }) => children;
  function DropdownMenuRadioGroup({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    children?: React.ReactNode;
  }) {
    return createElement(
      'select',
      {
        'data-os-move': '',
        value,
        onChange: (event: React.ChangeEvent<HTMLSelectElement>) =>
          onValueChange(event.target.value),
      },
      children
    );
  }
  function DropdownMenuRadioItem({
    value,
    children,
  }: {
    value: string;
    children?: React.ReactNode;
  }) {
    return createElement(
      'option',
      { value },
      React.Children.toArray(children).filter(child => typeof child === 'string')
    );
  }
  return {
    DropdownMenu,
    DropdownMenuTrigger: PassThrough,
    DropdownMenuContent: PassThrough,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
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

jest.mock('@/components/ui/tooltip', () => {
  const PassThrough = ({ children }: { children?: React.ReactNode }) => children;
  return { Tooltip: PassThrough, TooltipTrigger: PassThrough, TooltipContent: PassThrough };
});

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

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

const document = {
  tools: { edit: 'allow' },
  shell: { allowed_shells: ['bash'], fallback: 'ask', rules: [] },
  mcp_tools: {
    fallback: 'deny',
    rules: [{ pattern: 'catalog_*', action: 'ask', server: { url: 'https://mcp.test/*' } }],
  },
  custom_tools: {
    fallback: 'ask',
    rules: [{ pattern: 'lint_*', action: 'allow', source: 'plugin' }],
  },
  by_os: {
    linux: {
      mcp_tools: { fallback: 'deny', rules: [] },
    },
    macos: {
      mcp_tools: { fallback: 'deny', rules: [{ pattern: 'xcode_*', action: 'allow' }] },
    },
    windows: {
      tools: { websearch: 'deny' },
      custom_tools: {
        fallback: 'deny',
        rules: [{ pattern: 'windows_build_*', action: 'ask', source: 'project' }],
      },
    },
  },
} satisfies AgentPermissionsV2Document;

function installDom() {
  const { window, document: domDocument } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed = {
    window,
    document: domDocument,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLSelectElement: window.HTMLSelectElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(Date.now());
      return 1;
    },
    cancelAnimationFrame: () => undefined,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  for (const [name, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  domDocument.oninput = null;
  const container = domDocument.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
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

const loadEditorModule = () => import('./McpCustomToolsEditor');
type EditorModule = Awaited<ReturnType<typeof loadEditorModule>>;
let editorModule!: EditorModule;
let McpCustomToolsEditor!: typeof McpCustomToolsEditorComponent;
let mounted: Mounted | undefined;

beforeAll(async () => {
  editorModule = await loadEditorModule();
  McpCustomToolsEditor = editorModule.McpCustomToolsEditor;
});

function mountEditor(initialDocument: AgentPermissionsV2Document = document) {
  const dom = installDom();
  const changes: AgentPermissionsV2Document[] = [];
  const entry: Mounted = {
    cleanup: () => {
      if (entry.root) act(() => entry.root?.unmount());
      dom.cleanup();
    },
  };
  mounted = entry;

  function Harness() {
    const [current, setCurrent] = useState(initialDocument);
    return createElement(McpCustomToolsEditor, {
      document: current,
      disabled: false,
      onChange: next => {
        changes.push(next);
        setCurrent(next);
      },
    });
  }

  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(createElement(Harness));
  });
  return { ...dom, changes };
}

function click(element: HTMLElement) {
  void act(() => element.dispatchEvent(new Event('click', { bubbles: true })));
}

function reactProps<Props>(element: Element): Props {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('React element props missing');
  return (element as unknown as Record<string, unknown>)[key] as Props;
}

function changeInput(input: HTMLInputElement, value: string) {
  const props = reactProps<{
    onChange: (event: { target: { value: string } }) => void;
  }>(input);
  act(() => {
    props.onChange({ target: { value } });
  });
}

function changeSelect(select: HTMLSelectElement, value: string) {
  const props = reactProps<{
    onChange: (event: { target: { value: string } }) => void;
  }>(select);
  act(() => {
    props.onChange({ target: { value } });
  });
}

function byLabel<T extends Element>(container: HTMLElement, label: string): T {
  const element = container.querySelector<T>(`[aria-label="${label}"]`);
  if (!element) throw new Error(`Element missing: ${label}`);
  return element;
}

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
  jest.clearAllMocks();
});

describe('MCP and custom tool policy editing helpers', () => {
  it('keeps independent category fallbacks and unrelated fields', () => {
    const next = editorModule.setMcpToolsPolicy(document, 'all', {
      fallback: 'allow',
      rules: [
        { pattern: 'remote_*', action: 'ask', server: { url: 'https://remote.test/*' } },
        { pattern: 'local_*', action: 'deny' },
      ],
    });

    expect(next).toEqual({
      ...document,
      mcp_tools: {
        fallback: 'allow',
        rules: [
          { pattern: 'remote_*', action: 'ask', server: { url: 'https://remote.test/*' } },
          { pattern: 'local_*', action: 'deny' },
        ],
      },
    });
    expect(next.custom_tools).toBe(document.custom_tools);
    expect(next.shell).toBe(document.shell);
    expect(next.by_os).toBe(document.by_os);
    expect(parseAgentPermissionsV2(JSON.stringify(next))).toEqual({ ok: true, value: next });
  });

  it('edits and removes one OS category without changing another', () => {
    const withCustomTools = editorModule.setCustomToolsPolicy(document, 'windows', {
      fallback: 'deny',
      rules: [
        { pattern: 'project_*', action: 'ask', source: 'project' },
        { pattern: 'plugin_*', action: 'allow', source: 'plugin' },
      ],
    });
    const withoutMcpTools = editorModule.setMcpToolsPolicy(withCustomTools, 'windows', undefined);

    expect(editorModule.permissionSetForScope(withoutMcpTools, 'windows')).toEqual({
      tools: { websearch: 'deny' },
      custom_tools: {
        fallback: 'deny',
        rules: [
          { pattern: 'project_*', action: 'ask', source: 'project' },
          { pattern: 'plugin_*', action: 'allow', source: 'plugin' },
        ],
      },
    });
    expect(withoutMcpTools.mcp_tools).toBe(document.mcp_tools);
    expect(parseAgentPermissionsV2(JSON.stringify(withoutMcpTools))).toEqual({
      ok: true,
      value: withoutMcpTools,
    });
  });

  it('prunes empty OS scopes and empty by_os when removing the last category policy', () => {
    const document: AgentPermissionsV2Document = {
      tools: { edit: 'allow' },
      by_os: {
        linux: { mcp_tools: { fallback: 'deny', rules: [] } },
        macos: { custom_tools: { fallback: 'ask', rules: [] } },
      },
    };

    const withoutLinux = editorModule.setMcpToolsPolicy(document, 'linux', undefined);
    expect(withoutLinux).toEqual({
      tools: { edit: 'allow' },
      by_os: { macos: { custom_tools: { fallback: 'ask', rules: [] } } },
    });

    const withoutAny = editorModule.setCustomToolsPolicy(withoutLinux, 'macos', undefined);
    expect(withoutAny).toEqual({ tools: { edit: 'allow' } });
    expect('by_os' in withoutAny).toBe(false);
  });

  it('returns a fresh all-OS permission set without by_os', () => {
    const permissionSet = editorModule.permissionSetForScope(document, 'all');
    expect(permissionSet).toEqual({
      tools: { edit: 'allow' },
      shell: { allowed_shells: ['bash'], fallback: 'ask', rules: [] },
      mcp_tools: document.mcp_tools,
      custom_tools: document.custom_tools,
    });
    expect('by_os' in permissionSet).toBe(false);
    expect(permissionSet).not.toBe(document);
  });

  it('reorders rules without mutating them and ignores invalid moves', () => {
    const rules = [
      { pattern: 'first', action: 'allow' as const },
      { pattern: 'second', action: 'ask' as const },
      { pattern: 'third', action: 'deny' as const },
    ];

    expect(editorModule.moveCategoryRule(rules, 0, 2)).toEqual([rules[1], rules[2], rules[0]]);
    expect(editorModule.moveCategoryRule(rules, 1, 1)).toEqual(rules);
    expect(editorModule.moveCategoryRule(rules, 0, -1)).toEqual(rules);
    expect(editorModule.moveCategoryRule(rules, 4, 0)).toEqual(rules);
    expect(rules.map(rule => rule.pattern)).toEqual(['first', 'second', 'third']);
  });
});

describe('McpCustomToolsEditor', () => {
  it('uses the same table layout for MCP and Custom cards with headers and constraint help', () => {
    const { container } = mountEditor();
    const mcpSection = container.querySelector<HTMLElement>('section[aria-label="MCP tools"]');
    const customSection = container.querySelector<HTMLElement>(
      'section[aria-label="Custom tools"]'
    );
    const mcpTable = mcpSection?.querySelector<HTMLTableElement>('table');
    const customTable = customSection?.querySelector<HTMLTableElement>('table');

    expect(mcpTable?.getAttribute('aria-label')).toBe('MCP tools rules');
    expect(customTable?.getAttribute('aria-label')).toBe('Custom tools rules');
    expect(mcpTable?.className).toContain('min-w-[42rem]');
    expect(customTable?.className).toContain('min-w-[42rem]');
    expect(mcpTable?.parentElement?.className).toContain('overflow-x-auto');
    expect(customTable?.parentElement?.className).toContain('overflow-x-auto');
    expect(mcpTable?.querySelectorAll('thead th')).toHaveLength(5);
    expect(customTable?.querySelectorAll('thead th')).toHaveLength(5);
    expect(mcpSection?.textContent).toContain('Tool name pattern');
    expect(mcpSection?.textContent).toContain('URL constraint');
    expect(mcpSection?.textContent).toContain('OS');
    expect(mcpSection?.textContent).toContain('Permission');
    expect(customSection?.textContent).toContain('Source constraint');
    expect(byLabel(mcpSection as HTMLElement, 'About Tool name pattern')).not.toBeNull();
    expect(byLabel(mcpSection as HTMLElement, 'About URL constraint')).not.toBeNull();
    expect(byLabel(customSection as HTMLElement, 'About Source constraint')).not.toBeNull();
    expect(mcpSection?.textContent).toContain('Local MCP tools never match a URL constraint');
    for (const section of [mcpSection, customSection]) {
      expect(section?.textContent).toContain(
        'The last matching rule still applies, even if it appears earlier.'
      );
      expect(section?.textContent).toContain('The fallback applies only if no rule matches.');
    }
    expect(customSection?.textContent).toContain(
      'Any source matches both. Plugin and Tool file each match only that source.'
    );
  });

  it('edits patterns, actions, optional URLs, and the custom source selector', () => {
    const { container, changes } = mountEditor();
    changeInput(byLabel(container, 'Pattern 1 for MCP tools'), 'catalog_search_*');
    expect(changes.at(-1)?.mcp_tools?.rules[0]).toMatchObject({ pattern: 'catalog_search_*' });

    click(byLabel(container, 'Deny pattern 1 for MCP tools'));
    expect(changes.at(-1)?.mcp_tools?.rules[0]).toMatchObject({ action: 'deny' });

    changeInput(byLabel(container, 'URL constraint 1 for MCP tools'), 'https://other.test/*');
    expect(changes.at(-1)?.mcp_tools?.rules[0]).toMatchObject({
      server: { url: 'https://other.test/*' },
    });
    changeInput(byLabel(container, 'URL constraint 1 for MCP tools'), '');
    expect(changes.at(-1)?.mcp_tools?.rules[0]).not.toHaveProperty('server');

    const source = byLabel<HTMLSelectElement>(container, 'Source constraint 1 for Custom tools');
    expect(source.value).toBe('plugin');
    changeSelect(source, 'project');
    expect(changes.at(-1)?.custom_tools?.rules[0]).toMatchObject({ source: 'project' });
    changeSelect(
      byLabel<HTMLSelectElement>(container, 'Source constraint 1 for Custom tools'),
      'any'
    );
    expect(changes.at(-1)?.custom_tools?.rules[0]).not.toHaveProperty('source');
  });

  it('filters both cards from one search and operating-system toolbar', () => {
    const { container } = mountEditor();
    const search = container.querySelector<HTMLInputElement>(
      'input[placeholder="Search by tool, pattern, or action"]'
    );
    const os = container.querySelector<HTMLSelectElement>('select[id$="-os"]');
    if (!search || !os) throw new Error('Rules toolbar missing');

    changeInput(search, 'mcp.test');
    expect(
      Array.from(
        container.querySelectorAll<HTMLInputElement>('section[aria-label="MCP tools"] input')
      ).map(input => input.value)
    ).toEqual(['catalog_*', 'https://mcp.test/*']);
    expect(
      container.querySelectorAll('section[aria-label="Custom tools"] input[aria-label^="Pattern"]')
    ).toHaveLength(0);

    changeInput(search, '');
    changeSelect(os, 'windows');
    expect(
      container.querySelectorAll('section[aria-label="MCP tools"] input[aria-label^="Pattern"]')
    ).toHaveLength(0);
    expect(
      Array.from(
        container.querySelectorAll<HTMLInputElement>(
          'section[aria-label="Custom tools"] input[aria-label^="Pattern"]'
        )
      ).map(input => input.value)
    ).toEqual(['windows_build_*']);
  });

  it('resets populated fallbacks to Ask and explicitly removes fallback-only categories', () => {
    const { container, changes } = mountEditor();
    click(byLabel(container, 'Reset default for mcp tools in All OS'));
    expect(changes.at(-1)?.mcp_tools).toEqual({
      fallback: 'ask',
      rules: document.mcp_tools.rules,
    });

    click(byLabel(container, 'Remove default for mcp tools in Linux'));
    expect(changes.at(-1)?.by_os?.linux?.mcp_tools).toBeUndefined();
    expect(changes.at(-1)?.by_os).not.toHaveProperty('linux');
    expect(changes.at(-1)?.mcp_tools?.rules).toEqual(document.mcp_tools.rules);
    expect(changes.at(-1)?.by_os?.macos?.mcp_tools).toEqual(document.by_os.macos.mcp_tools);
  });

  it('keeps a fallback on last-rule deletion until explicitly removed in both scopes', () => {
    const { container, changes } = mountEditor();
    click(byLabel(container, 'Delete pattern 2 for Custom tools'));
    expect(changes.at(-1)?.by_os?.windows?.custom_tools).toEqual({ fallback: 'deny', rules: [] });
    click(byLabel(container, 'Remove default for custom tools in Windows'));
    expect(changes.at(-1)?.by_os?.windows).toEqual({ tools: document.by_os.windows.tools });
    click(byLabel(container, 'Delete pattern 1 for Custom tools'));
    expect(changes.at(-1)?.custom_tools).toEqual({ fallback: 'ask', rules: [] });
    click(byLabel(container, 'Remove default for custom tools in All OS'));
    expect(changes.at(-1)).not.toHaveProperty('custom_tools');
    expect(changes.at(-1)?.mcp_tools).toEqual(document.mcp_tools);
  });

  it('moves rules without silently dropping the source OS fallback', () => {
    const crossOsDocument = {
      by_os: {
        linux: {
          mcp_tools: {
            fallback: 'deny',
            rules: [{ pattern: 'linux_*', action: 'allow' }],
          },
        },
      },
    } satisfies AgentPermissionsV2Document;
    const { container, changes } = mountEditor(crossOsDocument);
    const osButton = byLabel(container, 'Operating system for pattern 1 for MCP tools: Linux');
    const moveSelect = osButton
      .closest<HTMLElement>('[data-dropdown-menu]')
      ?.querySelector<HTMLSelectElement>('select[data-os-move]');
    if (!moveSelect) throw new Error('Rule OS selector missing');

    changeSelect(moveSelect, 'macos');
    expect(changes.at(-1)?.by_os?.linux?.mcp_tools).toEqual({ fallback: 'deny', rules: [] });
    expect(changes.at(-1)?.by_os?.macos?.mcp_tools).toEqual({
      fallback: 'ask',
      rules: [{ pattern: 'linux_*', action: 'allow' }],
    });
  });

  it('clears a failed move after either toolbar filter changes without moving the rule', () => {
    const { container, changes } = mountEditor({
      mcp_tools: document.mcp_tools,
      by_os: {
        linux: {
          mcp_tools: {
            fallback: 'ask',
            rules: Array.from({ length: 100 }, () => ({ pattern: '*', action: 'deny' })),
          },
        },
      },
    });
    const search = container.querySelector<HTMLInputElement>('input[type="search"]');
    const os = container.querySelector<HTMLSelectElement>('select[id$="-os"]');
    if (!search || !os) throw new Error('Rules toolbar missing');
    function tryMove() {
      const move = byLabel(container, 'Operating system for pattern 1 for MCP tools: All OS')
        .closest('[data-dropdown-menu]')
        ?.querySelector<HTMLSelectElement>('select[data-os-move]');
      if (!move) throw new Error('Rule OS selector missing');
      changeSelect(move, 'linux');
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'rule limit for Linux'
      );
    }
    tryMove();
    changeInput(search, 'catalog');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    tryMove();
    changeSelect(os, 'macos');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(changes).toHaveLength(0);
  });
});
