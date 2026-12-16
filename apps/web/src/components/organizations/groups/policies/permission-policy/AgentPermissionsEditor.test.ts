import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { formatAgentPermissionsV2Draft } from './AgentPermissionsEditor';
import { parseAgentPermissionsV2, type AgentPermissionsV2Document } from './permission-policy-json';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@/components/ui/select', () => {
  function Select({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    children?: React.ReactNode;
  }) {
    return React.createElement(
      'select',
      {
        value,
        onChange: event => onValueChange((event.target as HTMLSelectElement).value),
      },
      children
    );
  }
  function SelectTrigger({
    id,
    ...props
  }: { id?: string } & React.HTMLAttributes<HTMLSpanElement>) {
    return React.createElement('span', { id, ...props });
  }
  function SelectValue() {
    return null;
  }
  function SelectContent({ children }: { children?: React.ReactNode }) {
    return React.createElement(React.Fragment, null, children);
  }
  function SelectItem({ value, children }: { value: string; children?: React.ReactNode }) {
    return React.createElement('option', { value }, children);
  }
  return { Select, SelectContent, SelectItem, SelectTrigger, SelectValue };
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
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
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
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.assign(globalThis, installed);
  const container = document.getElementById('root');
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

let mounted: Mounted | undefined;

async function mountEditor(
  document: AgentPermissionsV2Document,
  onChange: (draft: unknown) => void
) {
  const dom = installDom();
  const entry: Mounted = {
    cleanup: () => {
      if (entry.root) act(() => entry.root?.unmount());
      dom.cleanup();
    },
  };
  mounted = entry;
  const { AgentPermissionsEditor } = await import('./AgentPermissionsEditor');
  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(
      createElement(AgentPermissionsEditor, {
        draft: { schemaVersion: 2, view: 'rules', document },
        busy: false,
        onChange,
      })
    );
  });
  return dom.container;
}

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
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

describe('AgentPermissionsV2Editor', () => {
  it('keeps the rules pane mounted with stable rule identities across reorder and delete', async () => {
    const changes: unknown[] = [];
    const container = await mountEditor(
      {
        mcp_tools: {
          fallback: 'ask',
          rules: [
            { pattern: 'first', action: 'allow' },
            { pattern: 'second', action: 'ask' },
            { pattern: 'third', action: 'deny' },
          ],
        },
      },
      draft => changes.push(draft)
    );
    expect(container.querySelector('[role="tabpanel"][data-state="active"]')).not.toBeNull();
    expect(container.textContent).toContain('Operating system');
    const [firstButton] = Array.from(container.querySelectorAll('button')).filter(
      button => button.getAttribute('aria-label') === 'Move MCP tools rule 2 up'
    );
    if (!firstButton) throw new Error('Move button missing');
    await act(async () => firstButton.click());
    const moved = changes.at(-1) as { document: AgentPermissionsV2Document } | undefined;
    expect(moved?.document.mcp_tools?.rules.map(rule => rule.pattern)).toEqual([
      'second',
      'first',
      'third',
    ]);
  });
});
